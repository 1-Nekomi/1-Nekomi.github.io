---
title: C++--对象移动
description: 用于管理资源的一种重要手段

date: 2026-12-03T13:36:19+08:00
lastmod: 2026-12-03T13:36:19+08:00
tags:
 - C++
 - 拷贝控制
categories:
 - C++
math: false
mermaid: false
weight: 1002009003
---

# 对象移动

对于某些拷贝对象需要消耗大量时间且源对象后续不再使用的情况，实际上我们可以使用移动而不是拷贝的形式来转移对象，这样做可以大幅提高程序效率。在重新分配内存的过程，从旧内存将元素拷贝到新内存是没有必要的，移动元素是更好的选择。

在正式接触这方面的内容前，我们先了解一下前置必要知识： **右值引用** 。

## 右值引用

在此之前，我们了解了什么是左值，什么是右值（简单来说，左值就是在内存中持久化保存的数据，右值就是不在内存中持久化保存的数据，使用后会被立即销毁）。与左值引用类似，我们可以使用`&&`将一个引用绑定到右值上，例如：
~~~cpp
int i = 1024;
int &r = i; //true
int &&rr = i; //false
int &&rrr = r; //false
int &r2 = i * 42; // false;
int &&r3 = i * 42; //true
const int &r4 = i * 42; //true
~~~

既然右值引用所绑定的对象是即将被销毁的临时对象，这也意味着 **使用右值引用的代码可以自由接管所引用对象的资源** 。什么意思呢，意思就是我们通过右值引用可以像使用左值那样正常使用一个右值对象。

### 标准库move函数

拷贝操作在之前我们已经接触过了，但对于移动我们还是很陌生。

标准库为我们提供了一个用于移动的`move`函数，位于头文件`utility`中。通过上述的例子我们知道一个右值引用不能绑定到一个左值上，但通过移动语义，我们可以实现这种操作，例如：
~~~cpp
int i = 1024;
int &&r = std::move(i);
~~~

这说明`move`可以将一个左值变为右值，也可以将一个右值变为左值，但需要注意，右值引用的变量本身是左值。例如下面的操作无法通过编译：
~~~cpp
int i = 1024;
int &&r = std::move(i);
int &r1 = std::move(r);
~~~

实际上上述程序应该写成这种形式：
~~~cpp
int i = 1024;
int &&r = std::move(i);
int &r1 = r;
~~~

或者：
~~~cpp
int i = 1024;
int &&r = std::move(i);
int r1 = std::move(r);
~~~

读者可以通过自行分析上述程序来加深对左右值的理解。


> [!tip]
>
> 到这里可能读者会疑惑重重，既然移动语义是为了避免过多的拷贝行为，那么将一个左值转换为右值，再通过将其赋值给其他左值对象，似乎也没有避免拷贝这个行为，为什么还能说能够减少拷贝行为？
>
> 实际上`std::move`不移动任何资源，它仅仅只是把表达式转换成右值，从而让重载决议有机会选择“移动构造/移动赋值”。真正减少拷贝的是移动构造/移动赋值函数内部的资源转移。
>
> 通过下面的说明我们可以更深入地了解这一点。

---

接下来我们正式开始了解如何通过移动对象来减少不必要的拷贝行为。

## 移动构造函数和移动赋值运算符

### 移动构造函数

假设我们有这么一个类：

~~~cpp
class Buffer{
public:
    Buffer(size_t s):size(s){
        data = new int[s];
       	memset(data,0,s*sizeof(int)); //include cstring
    }
    Buffer(const Buffer& other) {        // 拷贝构造
        // 重新分配内存，并复制所有元素
        data = new int[other.size];
        std::copy(other.data, other.data + other.size, data);
        size = other.size;
    }
    
private:
    int *data;
    size_t size;
};
~~~

然后我们为其分配了一个十分巨大的数据库，例如：

~~~cpp
Buffer b1(655361024);
Buffer b2(b1);
~~~

运行上述程序我们会发现运行时间非常长（实际上大概有几秒左右），这是因为我们在用旧对象直接初始化构造新对象时，执行的是拷贝构造，但假设旧对象我们不打算使用了，其实可以使用移动构造函数，如下所示：
~~~cpp
class Buffer{
public:
    Buffer(size_t s):size(s){
        data = new int[s];
       	memset(data,0,s*sizeof(int)); //include cstring
    }
    
    Buffer(const Buffer& other) {        // 拷贝构造
        // 重新分配内存，并复制所有元素
        data = new int[other.size];
        std::copy(other.data, other.data + other.size, data);
        size = other.size;
    }
    
    Buffer(Buffer&& other) noexcept {    // 移动构造
        // 直接偷走指针，不分配、不复制
        data = other.data;
        size = other.size;
        other.data = nullptr;            // 让源对象处于可析构状态
        other.size = 0;
    }
    
private:
    int *data;
    size_t size;
};
~~~

接下来我们使用move将b1转换为右值，再来看看效率：
~~~cpp
Buffer b1(655361024);
Buffer b2 = std::move(b1);
~~~

运行会发现运行时间大幅减少了，这就避免了过多的拷贝行为，但需要注意的是，使用了`move`移动语义后，我们无法再保证源对象的元素稳定性，因此最好的办法是直接销毁源对象避免后续程序歧义。

> [!tip]
>
> 观察上述例子的移动构造函数，我们会发现其后有一个标记`noexcept`，这个标记主要是用于说明 **该函数不会抛出异常或者能够正常处理内部所有异常**。对于移动构造函数，其不应该让任何异常泄漏出这个函数，因此需要标记（如果定义在类外，也需要标记）。
>
> 除此之外，我们会发现不管是拷贝构造函数和移动构造函数，要调用它们都可以通过`=`运算符，那么编译器是怎么知道我们调用的是哪个构造函数？区别就看`=`运算符右边是左值还是右值。
>
> 如果右边是左值，那么会调用拷贝构造函数，如果右边是右值，那么会调用移动构造函数。
>
> 综上所述，要正确地使用移动语义，我们需要关注以下规则：
>
> - 左值默认按拷贝处理；
> - 临时对象是右值，可以安全地移动；
> - 如果你确定某个左值以后不再使用，就显式写 `std::move(a)`，表示“我愿意把它当成右值，允许掏空”。
>
> 但需要注意的是，假设一个类没有定义移动语义函数，那么即使临时对象是右值，也会使用拷贝控制函数。

### 移动赋值运算符

还是以上面的类为例子，我们将其中的移动构造函数替换为移动赋值运算符重载函数：
~~~cpp
class Buffer{
public:
    Buffer(size_t s):size(s){
        data = new int[s];
       	memset(data,0,s*sizeof(int));
    }

    Buffer(const Buffer& other) {        // 拷贝构造
        // 重新分配内存，并复制所有元素
        data = new int[other.size];
        std::copy(other.data, other.data + other.size, data);
        size = other.size;
    }

    Buffer& operator=(Buffer&& other) noexcept {    // 移动运算符
        //检查自赋值
        if (this != &other) {
            delete[] data;
            data = other.data;
            size = other.size;
            other.data = nullptr;
            other.size = 0;
        }

        return *this;
    }
    
private:
    int *data;
    size_t size;
};
~~~

接着我们尝试赋值：

~~~cpp
Buffer b1(655361024);
Buffer b2(10);
b2 = std::move(b1);
~~~

会发现执行时间依然会少很多，说明移动赋值运算符重载是有效的。

> [!tip]
>
> 对比移动构造函数和移动赋值运算符重载函数，我们会发现不论前者还是后者都有一个关键步骤： **使源对象可析构** 。原因在上一个tip中有说明过，如果我们要正确使用移动语义，前提条件之一就是保证源对象后续不再使用，因此就需要及时销毁源对象。

### 合成移动操作

编译器会为 **没有定义自己版本的拷贝控制成员且其所有数据成员都能移动构造或者移动赋值** 的类合成默认移动操作，例如：
~~~cpp
struct X{
  	int i; //内置类型可以移动
    std::string s; //有自己的移动操作
};

X x,x2 = std::move(x); //使用合成的移动构造函数
~~~

移动操作永远不会被定义为删除的函数，且如果需要将其显式声明为删除函数也需要遵循一定原则，具体的原则这里不介绍，因为关于移动操作，我认为编写程序的人应当具体分析该类的业务场景，从而确定是否为其定义移动操作，在这里介绍八股意义并不大。

## 成员函数的移动语义

如果在声明成员函数的时候，同时提供左值版本和右值版本，对于提高程序整体效率也是有帮助的，例如`vector`容器的`push_back`提供了两种版本：
~~~cpp
void push_back(const X&);
void push_back(X&&);
~~~

假设对于一个非常巨大的对象，我们想要将其加入`vector`中，可以使用其右值版本的`push_back`以减少加入所消耗的时间。

例如：

~~~cpp
std::vector<std::string> v;

string s = "Hello";
v.push_back(s); //调用 push_back(const std::string&)

v.push_back("World"); //调用 push_back(std::string&&)
~~~

## 右值和左值引用成员函数

一般来说，我们可以在任何一个对象上调用其成员函数，不论这个对象是左值还是右值，例如：
~~~cpp
std::string s1 = "Hello",s2 = "World";
auto n = (s1+s2).find('a');
~~~

同时我们甚至还可以对一个右值进行赋值：
~~~cpp
s1 + s2 = "No problem";
~~~

这是没有任何问题的，但是有时候这种行为会造成程序歧义，影响程序的可读性，我们想指出类中成员函数`this`指针所指向的对象的左右值属性，那么就可以在参数列表后加一个 **引用限定符** ，例如：
~~~cpp
class Foo{
public:
    Foo& operator=(const Foo&) &; //只能向可修改的左值赋值
};
~~~

其中引用限定符只能是`&`或者`&&`，分别指出`this`指针指向一个左值或右值（只有对应的左值/右值对象可以调用），引用限定符只能用于非`static`成员函数，必须同时出现在函数的声明和定义中。如果该函数还需要声明`const`，则引用限定符必须要在`const`限定符之后：
~~~cpp
class Foo{
public:
    Foo anotherMem() const &;
};
~~~

配合上述操作，我们可以实现一个~~很风骚的~~操作，如下所示：
~~~cpp
class Foo{
public:
    Foo retVal() && { return *this; }
    Foo& retFoo() & { return *this; }
};

int main(void){
	Foo i,j,k;
    k.retFoo() = i;
    j = std::move(k).retVal();
    return 0;
}
~~~

读者如果理解了上述内容，分析上面这段程序应该不成任何问题。

## 重载和引用函数

引用限定符还可以用于重载成员函数，例如：
~~~cpp
class Foo{
public:
    Foo sorted() &&; //可以用于可改变的右值
    Foo sorted() const &; //可以用于任何类型的Foo
private:
    std::vector<int> data;
};

Foo Foo::sorted() && {
    //对象为右值，可以直接原地排序
    std::sort(data.begin(),data.end());
    return *this;
}

Foo Foo::sorted() const &{
    //对象为左值，需要用一个中间变量排序
    Foo temp(*this);
    std::sort(temp.begin(),temp.end());
    return temp;
}
~~~

编译器会根据对象的左右值属性自行选择对应的重载函数执行，但需要注意，当我们定义两个及以上的相同名字或者相同参数列表的成员函数时，必须对所有函数加上引用限定符，或者所有都不加，否则会无法通过编译：
~~~cpp
class Foo{
public:
    Foo sorted() &&;
    Foo sorted() const; //error
    
    using Comp = bool(const int&,const int&);
    Foo sorted(Comp*);
    Foo sorted(Comp*) const;
};
~~~

---

可以看到有关对象移动这方面的内容还是非常多的，可能部分地方理解会存在困难，读者最好自行再举一些例子自行尝试并加深理解，这部分的内容对优化程序效率非常重要，可以说是常见有效手段之一。
