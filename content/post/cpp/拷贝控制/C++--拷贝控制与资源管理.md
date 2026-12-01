---
title: C++--拷贝控制与资源管理
description: 说明了如何控制一个类的拷贝行为，并借此更好地管理资源

date: 2026-12-01T14:20:18+08:00
lastmod: 2026-12-01T14:20:18+08:00
tags:
 - C++
 - 拷贝控制
categories:
 - C++
math: false
mermaid: false
weight: 1002009001
---

# 拷贝控制与资源管理

​    在之前我们接触了如何自定义一个类的拷贝行为，在本部分，将更详细地说明我们如何通过控制类的拷贝行为来管理资源。

一般来说，类的拷贝行为可以让其看来像一个值或者一个指针，这取决于我们想要怎样进行拷贝。前者一般是复制一个副本，后者是共享同一份对象。

为了更好地描述，我们使用下面这个类进行说明：
~~~cpp
class HasPtr{
private:
    std::string *ps;
    int i;
public:
    HasPtr(const std::string &s = std::string()):ps(new std::string(s)),i(0){ }
};
~~~

## 行为像值的类

为了实现类值行为，我们一般需要保证以下条件：

1. 定义一个拷贝赋值函数，完成副本的拷贝
2. 定义一个析构函数，完成对成员的资源的释放
3. 定义一个拷贝运算符来释放对象当前的成员，并从右侧对象拷贝成员

因此这个版本的`HasPtr`应当是这样的：
~~~cpp
class HasPtr{
private:
    std::string *ps;
    int i;
public:
    HasPtr(const std::string &s = std::string()):ps(new std::string(s)),i(0){ }
    //new
    HasPtr(const HasPtr& p):ps(new std::string(*p.ps)),i(p.i){ }
    HasPtr& operator=(const HasPtr&);
    ~HasPtr(){ delete ps; }
};

HasPtr& HasPtr::operator=(const HasPtr& rhs){
    auto newp = new std::string(*rhs.ps);
    delete ps;//释放旧内存
    ps = newp; //拷贝
    i = rhs.i;
    return *this;
}
~~~

这样就可以确保我们在拷贝副本的过程中能够顺利完成拷贝，也不会发生内存泄漏的行为。如此一来我们就能够像拷贝值一样拷贝类对象了。

> [!warning]
>
> 需要注意的是，我们必须使用一个中间变量来承载赋值符号右侧对象的资源，如果一上来就释放掉符号左侧对象的资源，可能会发生一些难以预料的错误，例如我们将拷贝赋值运算符函数更改成如下这样：
> ~~~cpp
> HasPtr& HasPtr::operator=(const HasPtr& rhs){
>     delete ps;
>     ps = new std::string(*(rhs.ps));
>     i = rhs.i;
>     return *this;
> }
> ~~~
>
> 试想一下，假设rhs和this指针所对应的对象均为同一个，那么上述的拷贝行为会导致从一个已释放的内存中拷贝资源，会造成解引用空指针的错误，引发程序崩溃。
>
> 因此，在进行销毁左侧运算对象资源前，最好使用一个中间变量拷贝右侧运算对象资源。

## 行为像指针的类

为了定义行为像指针的类，我们可以参考`share_ptr`中的引用计数来帮助我们更好地共享资源，引用计数的工作原理如下所示：

1. 除了初始化对象，每个构造函数（拷贝构造函数除外）还需要创建一个引用计数，用来记录有多少对象与正在创建的对象共享状态。
2. 拷贝构造函数不分配新的计数器，而是拷贝给定对象的数据成员，包括计数器。拷贝构造函数需要递增共享的计数器。
3. 析构函数需要递减计数器，如果计数器变为0，则析构函数需要释放状态。
4. 拷贝赋值运算符递增右侧运算对象的计数器，递减左侧运算对象的计数器。如果左侧运算对象的计数器归零，则拷贝赋值运算符需要释放左侧运算对象的状态。

> [!tip]
>
> 如果对上述原理理解存在困难，下面会详细解释上面的原理，如果理解的读者可以自行跳过。
>
> 对于第1条，这一个不难理解，当只有创建一个新对象的时候才会创建一个新的引用计数器。
>
> 对于第2条，当我们用直接初始化形式拷贝一个对象，那么我们应该继承拷贝对象的引用计数器并递增，而不是创建一个新的引用计数器。因为两个对象共享的是同一份资源。
>
> 对于第3条，当引用计数归0，说明没有对象使用这一份资源了，为了避免内存泄漏，我们应该将其释放掉。
>
> 对于第4条，假设存在语句`lsh = rsh`，这个语句本质是`lsh`放弃对其资源的管理，加入对`rsh`所持有资源的管理。因此对于原本`lsh`的计数器应当递减，而对于`rsh`的计数器应当递增，并且需要将`lsh`中资源的索引指向`rsh`所持有的资源（包括计数器）。

接下来我们需要考虑引用计数应该以什么形式放在类中，假设我们将引用计数作为一个普通的值放在类中，考虑下面的例子：
~~~cpp
HasPtr p1("Hello");
HasPtr p2(p1);
HasPtr p3(p1);//共享同一个对象
~~~

假设引用计数保存在每个对象内，创建p3时我们无法更新p2的计数器，这就导致了引用计数无法正常工作的问题。

因此，引用计数器应该是公有的，且必须是动态资源，如下所示：

~~~cpp
class HasPtr{
private:
    std::string *ps;
    int i;
    std::size_t *use; //引用计数
public:
    HasPtr(const std::string &s = std::string()):ps(new std::string(s)),i(0),use(new std::size_t(1)){ }
    HasPtr(const HasPtr& p):ps(p.ps),i(p.i),use(p.use){ ++*use; }
    
    HasPtr& operator=(const HasPtr& rhs){
        ++*rhs.use;
        if(--*use == 0){
            delete ps;
            delete use;
        }
        ps = rhs.ps;
        i = rhs.i;
        use = rhs.use;
        return *this;
    }
    
    ~HasPtr(){
        if(--*use == 0){
            delete ps;
            delete use;
        }
    }
};
~~~

---

上面说明了如何将类的拷贝行为定义成与值或者指针形式，对于不同场景应该选择不同的拷贝行为。例如一个类需要精确控制资源，避免过多的资源内存占用，就应该选择指针形式；如果一个类需要更复杂的资源形式，应该选择值形式。在编码的过程中应当设计好每一个类的拷贝行为以确保整个模块可以高效工作。