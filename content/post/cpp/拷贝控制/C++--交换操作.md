---
title: C++--交换操作
description: 利用交换操作来控制资源

date: 2026-12-01T15:38:50+08:00
lastmod: 2026-12-01T15:38:50+08:00
tags:
 - C++
 - 拷贝控制
categories:
 - C++
math: false
mermaid: false
weight: 1002009002
---

# 交换操作

​    正如我们使用值那样，有时候我们也会遇到需要交换对象资源的情况，例如在进行排序的时候我们可能会用到交换这个操作。

标准库为内置类型提供了`swap`函数，我们可以通过这个函数来实现内置类型的交换，例如：
~~~cpp
#include<iostream>
#include<string>

int main(void){
    std::string s1("Hello");
    std::string s2("World");
    std::cout << s1 << " " << s2 << std::endl;

    std::swap(s1,s2);

    std::cout << s1 << " " << s2 << std::endl;

    return 0;
}
~~~

运行结果如下：
~~~txt
Hello World
World Hello
~~~

## 自定义swap操作

但对于我们自定义的数据类型，标准库的`swap`有时候并不能实现我们理想中的交换操作，因为标准库的`swap`会产生不必要的拷贝行为，例如对于下面这个类：

~~~cpp
class HasPtr{
private:
    std::string *ps;
    int i;
public:
    HasPtr(const std::string &s = std::string()):ps(new std::string(s)),i(0){ }
};

struct Foo{
    HasPtr h;
}
~~~

如果我们使用标准库的`swap`操作，会直接拷贝`HasPtr`对象，这就产生了一些不必要的开销。

因此对于这种类，我们应该自定义`swap`操作，而不是使用标准库`swap`操作。如下所示：
~~~cpp
class HasPtr{
private:
    std::string *ps;
    int i;
public:
    HasPtr(const std::string &s = std::string()):ps(new std::string(s)),i(0){ }
    friend void swap(HasPtr& lhs,HasPtr& rhs);
};

struct Foo{
    HasPtr h;
    friend void swap(Foo& lhs,Foo& rhs);
}

void swap(HasPtr& lhs,HasPtr& rhs){
    std::swap(lhs.ps,rhs.ps);
    std::swap(lhs.i,rhs.i);
}

void swap(Foo& lhs,Foo& rhs){
    swap(lhs.h,rhs.h);
}
~~~

这里需要注意的是，对于`Foo`类调用的`swap`函数，其是`HasPtr`类自己定义的交换操作，因此不会产生多余的开销。

## 在赋值运算符中使用swap

可以在重载类的赋值运算符时使用swap操作，这被称为 **拷贝并交换** ，以`HasPtr`为例：
~~~cpp
HasPtr& HasPtr::operator=(HasPtr rhs){
    //拷贝临时对象并将其交换到左侧对象中
    swap(*this,rhs);
    return *this;
}
~~~

这样相比之前我们接触到的先用一个临时对象接收右侧对象资源的方法更简单也更安全。以上述代码为例，最终`this`指针所指向的对象中的`string`指针成员会指向一个新分配的`string`数据，其为右侧运算对象成员的一个副本。

这种方法也不需要担心内存泄漏，当`swap`语句执行完成后，`rhs`指向了原本左侧对象的内存地址，因此当`rhs`生命周期结束时会自动释放掉左侧对象原本的内存空间。